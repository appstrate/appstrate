// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "bun:test";
import type { TranscriptEntry } from "@appstrate/core/transcript";
import {
  ATTACHMENT_IMAGE_BUDGET_BYTES,
  REQUEST_BINARY_BUDGET_BYTES,
  loadAttachmentImages,
  readPromptPdfs,
} from "../src/attachment-inputs.ts";
import { createTurnPdfInput, type FileInputHost } from "../src/pdf-input.ts";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import { INLINE_IMAGE_BUDGET_BYTES } from "../src/inline-image-budget.ts";

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;

function user(id: string, ...uris: string[]): UserEntry {
  return {
    id,
    turn_id: "trn_1",
    kind: "message",
    role: "user",
    parts: [
      { type: "text", content: "regarde" },
      ...uris.map((uri) => ({
        type: "file" as const,
        uri,
        mime_type: uri.endsWith(".pdf") ? "application/pdf" : "image/png",
      })),
    ],
  };
}

const HOST: FileInputHost = { hint: "Read it with a tool.", log: { warn() {} } };
const signal = new AbortController().signal;
const IMAGES = { image: true };
const pixel = { mime: "image/png", bytes: new Uint8Array([1, 2, 3]) };

describe("loadAttachmentImages", () => {
  it("reads recent supported images once and keeps the original bytes", async () => {
    const reads: string[] = [];
    const messages = Array.from({ length: 5 }, (_, i) =>
      user(String(i), `appfile://file_${i}`, `appfile://file_${i}`, "appfile://file_doc.pdf"),
    );
    const result = await loadAttachmentImages(
      messages,
      IMAGES,
      async (uri, { maxBytes: limit }) => {
        reads.push(uri);
        expect(limit).toBe(RESOURCE_BLOB_MAX_BYTES);
        return pixel;
      },
      signal,
      HOST.log,
    );
    expect(reads).toEqual(["appfile://file_4", "appfile://file_3", "appfile://file_2"]);
    expect(result.get("4")?.get(reads[0]!)).toEqual({
      type: "image",
      data: "AQID",
      mimeType: "image/png",
    });
  });

  it("expires an image after three subsequent user messages even if all are text only", async () => {
    const image = user("image", "appfile://file_chart");
    const messages = [image, user("text1"), user("text2")];
    const reads: string[] = [];
    const read = async (uri: string) => {
      reads.push(uri);
      return pixel;
    };
    expect(
      (await loadAttachmentImages(messages, IMAGES, read, signal, HOST.log)).has(image.id),
    ).toBe(true);
    expect(
      (await loadAttachmentImages([...messages, user("text3")], IMAGES, read, signal, HOST.log))
        .size,
    ).toBe(0);
    expect(reads).toEqual(["appfile://file_chart"]);
  });

  it("bounds reads per message and shares a byte budget across replay and the current request", async () => {
    const messages = Array.from({ length: 5 }, (_, i) =>
      user(String(i), ...Array.from({ length: 6 }, (_, j) => `appfile://file_${i}_${j}`)),
    );
    const small = await loadAttachmentImages(
      messages,
      IMAGES,
      async () => ({ ...pixel, bytes: new Uint8Array(1024) }),
      signal,
      HOST.log,
    );
    expect(small.get("4")?.size).toBe(4);
    const result = await loadAttachmentImages(
      messages,
      IMAGES,
      async (_uri, { maxBytes }) => ({ ...pixel, bytes: new Uint8Array(maxBytes) }),
      signal,
      HOST.log,
    );
    const total = [...result.values()].reduce(
      (sum, images) => sum + [...images.values()].reduce((n, image) => n + image.data.length, 0),
      0,
    );
    // The attachments' share, up to the base64 rounding of the last image.
    expect(total).toBeLessThanOrEqual(ATTACHMENT_IMAGE_BUDGET_BYTES);
    expect(total).toBeGreaterThan(ATTACHMENT_IMAGE_BUDGET_BYTES - 8);
  });

  it("keeps every binary of one request, together, under the llm-proxy's 10 MiB request cap", () => {
    const pdfs = Math.ceil(RESOURCE_BLOB_MAX_BYTES / 3) * 4;
    expect(ATTACHMENT_IMAGE_BUDGET_BYTES + INLINE_IMAGE_BUDGET_BYTES + pdfs).toBe(
      REQUEST_BINARY_BUDGET_BYTES,
    );
    // Room for the text of the conversation, which the request carries too.
    expect(10 * 1024 * 1024 - REQUEST_BINARY_BUDGET_BYTES).toBeGreaterThanOrEqual(3 * 1024 * 1024);
  });

  it("reads nothing for a model that is sent no image", async () => {
    const read = async () => {
      throw new Error("must not read");
    };
    const messages = [user("1", "appfile://file_chart")];
    const result = await loadAttachmentImages(messages, { image: false }, read, signal, HOST.log);
    expect(result.size).toBe(0);
  });

  it("keeps working after an inaccessible or missing file", async () => {
    const result = await loadAttachmentImages(
      [user("1", "gone", "denied", "ok")],
      IMAGES,
      async (uri) => {
        if (uri === "gone") throw new Error("storage unavailable");
        return uri === "denied" ? null : pixel;
      },
      signal,
      HOST.log,
    );
    expect([...result.get("1")!.keys()]).toEqual(["ok"]);
  });
});

describe("readPromptPdfs", () => {
  it("reads at most four distinct PDFs and keeps a receipt for the fifth", async () => {
    const uris = ["0.pdf", "0.pdf", "1.pdf", "2.pdf", "3.pdf", "4.pdf"];
    const read: string[] = [];
    const receipts = await readPromptPdfs(
      user("current", ...uris).parts,
      createTurnPdfInput({ api: "openai-responses" }, { image: true, pdf: true }, HOST),
      async (uri) => {
        read.push(uri);
        return { mime: "application/pdf", bytes: new TextEncoder().encode("%PDF-1.7") };
      },
      signal,
      HOST,
    );
    expect(read).toEqual(["0.pdf", "1.pdf", "2.pdf", "3.pdf"]);
    expect(receipts.get("4.pdf")).toContain("at most 4 per message");
  });

  it("reads no PDF when the turn sends none, and tells the model why", async () => {
    const turn = createTurnPdfInput(
      { api: "openai-responses" },
      { image: false, pdf: false },
      HOST,
    );
    const receipts = await readPromptPdfs(
      user("current", "0.pdf").parts,
      turn,
      async () => {
        throw new Error("must not read");
      },
      signal,
      HOST,
    );
    expect(receipts.get("0.pdf")).toBe(turn.unsupported!);
  });
});
