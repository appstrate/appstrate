// SPDX-License-Identifier: Apache-2.0

import type { TranscriptEntry } from "@appstrate/core/transcript";
import type { FileInputHost, TurnPdfInput } from "./pdf-input.ts";
import { isRasterImageMime } from "@appstrate/core/mime";
import { RESOURCE_BLOB_MAX_BYTES } from "@appstrate/mcp-transport";
import { INLINE_IMAGE_BUDGET_BYTES } from "./inline-image-budget.ts";
import type { Message } from "./pi-sdk.ts";
import { FILES_PER_KIND_PER_MESSAGE, TURN_PDF_MAX_BYTES, type FileKind } from "./file-input.ts";

type UserContent = Extract<Message, { role: "user" }>["content"];
export type PiImageContent = Extract<Exclude<UserContent, string>[number], { type: "image" }>;
export type AttachmentImages = ReadonlyMap<string, ReadonlyMap<string, PiImageContent>>;

/**
 * Base64 bytes of binary input one model request may carry, in all: under the llm-proxy's default
 * request cap (`LLM_PROXY_LIMITS.max_request_bytes`, 10 MiB) with room left for the text of the
 * conversation. The three kinds of binary share it, each bounded on its own path:
 * - tool-result images: {@link INLINE_IMAGE_BUDGET_BYTES}, by the runner's `inlineImageBudgetExtension`;
 * - PDFs: {@link TURN_PDF_MAX_BYTES} raw per turn, by `createTurnPdfInput`;
 * - attachment images: what is left, {@link ATTACHMENT_IMAGE_BUDGET_BYTES}.
 */
export const REQUEST_BINARY_BUDGET_BYTES = 7 * 1024 * 1024;

/** Base64 size of `bytes` raw bytes. */
const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;

/** The attachment images' share of {@link REQUEST_BINARY_BUDGET_BYTES}. */
export const ATTACHMENT_IMAGE_BUDGET_BYTES =
  REQUEST_BINARY_BUDGET_BYTES - INLINE_IMAGE_BUDGET_BYTES - base64Size(TURN_PDF_MAX_BYTES);

/** Images are eligible in the newest three user messages, including the current prompt. */
const RECENT_USER_MESSAGES = 3;

/** A file as its owner hands it over: what the caller may read, within the bytes it may cost. */
export interface AttachmentContent {
  mime: string;
  bytes: Uint8Array;
}

type UserEntry = Extract<TranscriptEntry, { kind: "message"; role: "user" }>;
type FilePart = Extract<UserEntry["parts"][number], { type: "file" }>;

/** Rebuild recent image inputs from their files, newest turn first. */
export async function loadAttachmentImages(
  messages: readonly Pick<UserEntry, "id" | "parts" | "kind" | "role">[],
  read: (uri: string, maxBytes: number) => Promise<AttachmentContent | null>,
  signal: AbortSignal,
  log: FileInputHost["log"],
): Promise<AttachmentImages> {
  const result = new Map<string, Map<string, PiImageContent>>();
  let remaining = ATTACHMENT_IMAGE_BUDGET_BYTES;
  let turns = 0;
  for (
    let index = messages.length - 1;
    index >= 0 && turns < RECENT_USER_MESSAGES && remaining >= 4;
    index--
  ) {
    const message = messages[index]!;
    if (message.role !== "user") continue;
    turns++;
    const uris = new Set(
      message.parts.flatMap((part) =>
        part.type === "file" && isRasterImageMime(part.mime_type) ? [part.uri] : [],
      ),
    );
    const images = new Map<string, PiImageContent>();
    for (const uri of [...uris].slice(0, FILES_PER_KIND_PER_MESSAGE)) {
      signal.throwIfAborted();
      const maxBytes = Math.min(RESOURCE_BLOB_MAX_BYTES, Math.floor(remaining / 4) * 3);
      if (!maxBytes) break;
      try {
        const file = await read(uri, maxBytes);
        if (!file || !isRasterImageMime(file.mime)) continue;
        const data = Buffer.from(file.bytes).toString("base64");
        remaining -= data.length;
        images.set(uri, { type: "image", data, mimeType: file.mime });
      } catch (error) {
        signal.throwIfAborted();
        log.warn("image attachment skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (images.size) result.set(message.id, images);
  }
  return result;
}

export type ReadAttachment = (
  uri: string,
  /** A file over `maxBytes` is refused before its bytes are read. */
  options: { kind: FileKind; maxBytes: number; signal: AbortSignal },
) => Promise<AttachmentContent | null>;

/**
 * Only a PDF explicitly attached to this prompt is sent. A later turn reads it again with a tool,
 * which checks the caller's current permissions.
 */
export async function readPromptPdfs(
  parts: readonly UserEntry["parts"][number][],
  pdfInput: TurnPdfInput,
  read: ReadAttachment | undefined,
  signal: AbortSignal,
  { hint, log }: FileInputHost,
): Promise<Map<string, string>> {
  const receipts = new Map<string, string>();
  const pdfs = parts.filter(
    (part): part is FilePart => part.type === "file" && part.mime_type === "application/pdf",
  );
  for (const part of pdfs) {
    if (receipts.has(part.uri)) continue;
    signal.throwIfAborted();
    let note = `PDF content unavailable (unreadable or over the inline limit). ${hint}`;
    // A model that reads no PDF says so for every one; the per-message cap applies only when it does.
    if (pdfInput.unsupported) {
      note = pdfInput.unsupported;
    } else if (receipts.size >= FILES_PER_KIND_PER_MESSAGE) {
      note = `PDF omitted: at most ${FILES_PER_KIND_PER_MESSAGE} per message. ${hint}`;
    } else if (read) {
      try {
        const file = await read(part.uri, {
          kind: "pdf",
          maxBytes: RESOURCE_BLOB_MAX_BYTES,
          signal,
        });
        if (file) {
          const pdf = pdfInput.add({
            name: part.name ?? "attachment.pdf",
            data: Buffer.from(file.bytes).toString("base64"),
          });
          note = "reference" in pdf ? pdf.reference : pdf.note;
        }
      } catch (error) {
        signal.throwIfAborted();
        log.warn("PDF attachment skipped", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    receipts.set(part.uri, note);
  }
  return receipts;
}
