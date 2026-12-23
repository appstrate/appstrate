// SPDX-License-Identifier: Apache-2.0

import { sanitizeFilename } from "@appstrate/core/naming";
import { TURN_PDF_MAX_BYTES } from "../attachment-limits.ts";
import type { ExtensionFactory } from "@appstrate/runner-pi";
import {
  toolResultText,
  WIRE_PARTS,
  withToolResultText,
  type FileDelivery,
  type GeminiToolResult,
  type PdfFile,
  type PdfWireApi,
  type PdfWireParts,
} from "../file-input.ts";
import { logger } from "../logger.ts";

/** A one-turn reference to a PDF, swapped for the file itself at serialization. */
const REFERENCE_PREFIX = "[pdf:";
const REFERENCE = new RegExp(`\\${REFERENCE_PREFIX}[0-9a-f-]{36}\\]`, "g");

/** What the model is told to do with a file it is not sent. */
export const INLINE_RUN_HINT = "Use an inline run to inspect the file.";
/** Why a turn sends no PDF: one sentence per cause, shared by every PDF it withholds. */
const PDF_NOT_SENT = {
  format: `This model's chat adapter has no PDF input format. ${INLINE_RUN_HINT}`,
  textOnly: `This model is declared without image input, so it reads no PDF. ${INLINE_RUN_HINT}`,
};

/**
 * A delivered PDF gets only a reference, placed in the in-memory Pi message and swapped at
 * serialization for the file, or for a pointer if the file is withheld: no text of its own
 * claims a delivery a replay could take back. Any other PDF gets a note saying why.
 */
type PdfReceipt = { reference: string } | { note: string };

export interface TurnPdfInput {
  /** Why this turn sends no PDF, told to the model for each one; undefined when it sends them. */
  unsupported?: string;
  /** Without a tool call id, the PDF belongs to the current user message. */
  add(file: PdfFile, toolCallId?: string): PdfReceipt;
  extension: ExtensionFactory;
}

interface StoredFile extends PdfFile {
  source?: string;
  receipt: { reference: string };
}

/** pi-ai builds payloads as plain JSON; each encoder reads only what its converter writes. */
type Block = { type?: unknown; text?: unknown; cache_control?: unknown; [key: string]: unknown };
type Message = Record<string, unknown>;

type Owns = (file: StoredFile) => boolean;

/** The files a tool call supplied, or the user message without an id. */
const from =
  (source?: string): Owns =>
  (file) =>
    file.source === source;

/**
 * Removes the references from an item's text blocks and returns the files the item owns;
 * `undefined` when the item carries no reference.
 */
type Strip = (blocks: Block[], owns: Owns) => { blocks: Block[]; files: StoredFile[] } | undefined;

interface PdfEncoder {
  /** Where the payload keeps its conversation. */
  conversation: "input" | "messages" | "contents";
  /** The tool call id as the API writes it on the wire. */
  source(toolCallId: string): string;
  encode(items: Message[], strip: Strip, parts: PdfWireParts, compat: unknown): Message[];
}

const toBlocks = (content: unknown, parts: PdfWireParts): Block[] | undefined =>
  typeof content === "string"
    ? [parts.writeText(content)]
    : Array.isArray(content)
      ? content
      : undefined;

const sameBlocks = (a: Block[], b: Block[]) =>
  a.length === b.length && a.every((block, i) => block === b[i]);

/** A tool result's text once its references are gone; what stands in when nothing is left. */
const resultText = (taken: NonNullable<ReturnType<Strip>>, empty: string) =>
  taken.blocks.map((block) => block.text).join("\n") ||
  (taken.files.length ? "(see attached PDF)" : empty);

const cacheMark = (blocks: Block[]) => blocks.find((block) => block?.cache_control)?.cache_control;

/** pi-ai marks one block of the last message; a rewrite moves it to the new last cacheable one. */
function keepCacheMark(before: Block[], after: Block[], cacheable: (block: Block) => boolean) {
  const mark = cacheMark(before);
  if (!mark) return after;
  const blocks: Block[] = after.map(({ cache_control: _, ...block }) => block);
  const last = blocks.findLastIndex(cacheable);
  if (last >= 0) blocks[last] = { ...blocks[last], cache_control: mark };
  return blocks;
}

/** Items of a Responses request that carry a tool's output: plain and grammar (custom) tools. */
const TOOL_OUTPUT_TYPES = new Set<unknown>(["function_call_output", "custom_tool_call_output"]);

const RESPONSES: PdfEncoder = {
  // Pi pairs Responses calls as "call_id|item_id"; only call_id goes on the wire.
  source: (id) => id.split("|", 1)[0]!,
  conversation: "input",
  encode: (items, strip, parts) =>
    items.map((item) => {
      const user = item?.role === "user";
      if (!user && !TOOL_OUTPUT_TYPES.has(item?.type)) return item;
      const key = user ? "content" : "output";
      const blocks = toBlocks(item[key], parts);
      const taken = blocks && strip(blocks, from(user ? undefined : String(item.call_id)));
      if (!taken) return item;
      return { ...item, [key]: [...taken.blocks, ...taken.files.map(parts.writePdf)] };
    }),
};

const ANTHROPIC: PdfEncoder = {
  // pi-ai normalizes only another model's tool call ids; this turn's reach the wire unchanged.
  source: (id) => id,
  conversation: "messages",
  encode: (items, strip, parts) =>
    items.map((message) => {
      const blocks = message?.role === "user" && toBlocks(message.content, parts);
      if (!blocks) return message;
      // pi-ai merges a step's tool results into one user message of tool_result blocks.
      const withResults = blocks.map((block) => {
        const inner = block?.type === "tool_result" && toBlocks(block.content, parts);
        const taken = inner && strip(inner, from(String(block.tool_use_id)));
        if (!taken) return block;
        const content = [...taken.blocks, ...taken.files.map(parts.writePdf)];
        return { ...block, content: content.length ? content : "" };
      });
      const taken = strip(withResults, from());
      const next = taken ? [...taken.blocks, ...taken.files.map(parts.writePdf)] : withResults;
      if (sameBlocks(next, blocks)) return message;
      return { ...message, content: keepCacheMark(blocks, next, () => true) };
    }),
};

/** The caption of pi-ai's user message for tool images, which a tool's PDFs join. */
const TOOL_IMAGES_CAPTION = "Attached image(s) from tool result:";

const requiresAssistantAfterToolResult = (compat: unknown) =>
  typeof compat === "object" &&
  compat !== null &&
  "requiresAssistantAfterToolResult" in compat &&
  compat.requiresAssistantAfterToolResult === true;

const COMPLETIONS: PdfEncoder = {
  // pi-ai normalizes only another model's tool call ids; this turn's reach the wire unchanged.
  source: (id) => id,
  conversation: "messages",
  encode(items, strip, parts, compat) {
    const isText = (block: Block) => parts.textOf(block) !== undefined;
    const input = [...items];
    const bridged = requiresAssistantAfterToolResult(compat);
    const messages: Message[] = [];
    let files: Block[] = [];
    for (let i = 0; i < input.length; i++) {
      const message = input[i]!;
      const tool = message?.role === "tool";
      const blocks = (tool || message?.role === "user") && toBlocks(message.content, parts);
      const source = tool ? String(message.tool_call_id) : undefined;
      const taken = blocks && strip(blocks, from(source));
      if (!blocks || !taken) messages.push(message);
      else if (!tool) {
        const content = [...taken.blocks, ...taken.files.map(parts.writePdf)];
        messages.push({ ...message, content: keepCacheMark(blocks, content, isText) });
      } else {
        files.push(...taken.files.map(parts.writePdf));
        const text = resultText(taken, "(no tool output)");
        const mark = cacheMark(blocks);
        messages.push({
          ...message,
          content: mark ? [{ ...parts.writeText(text), cache_control: mark }] : text,
        });
      }
      if (!tool || !files.length || input[i + 1]?.role === "tool") continue;
      // Tool messages are text only: like pi-ai's tool images, the PDFs follow the run in a user
      // message, pi-ai's own image message when it wrote one.
      const at = i + (bridged ? 2 : 1);
      const images = input[at];
      if (
        images?.role === "user" &&
        Array.isArray(images.content) &&
        images.content[0]?.text === TOOL_IMAGES_CAPTION
      ) {
        input[at] = { ...images, content: [...images.content, ...files] };
      } else {
        // pi-ai marks the last message: a marked tool message hands its mark to the new last one.
        const last = messages.at(-1)!;
        const lastBlocks = toBlocks(last.content, parts)!;
        const mark = cacheMark(lastBlocks);
        if (mark) {
          const text = lastBlocks.map((block) => block.text).join("\n");
          messages[messages.length - 1] = { ...last, content: text };
        }
        if (bridged) {
          messages.push({ role: "assistant", content: "I have processed the tool results." });
        }
        const caption = parts.writeText("Attached PDF(s) from tool result:");
        messages.push({
          role: "user",
          content: [mark ? { ...caption, cache_control: mark } : caption, ...files],
        });
      }
      files = [];
    }
    return messages;
  },
};

/** The caption of pi-ai's user turn for tool images, on a model whose tool results hold none. */
const GEMINI_TOOL_IMAGE_CAPTION = "Tool result image:";

const GEMINI: PdfEncoder = {
  // pi-ai normalizes only another model's tool call ids; this turn's reach the wire unchanged.
  source: (id) => id,
  conversation: "contents",
  encode(items, strip, parts) {
    const input = [...items];
    const contents: Message[] = [];
    const delivered = new Set<StoredFile>();
    // A result without its call's id is told apart by the reference itself: it is unique, and the
    // result of its own call is the first to carry it.
    const unclaimed: Owns = (file) => file.source !== undefined && !delivered.has(file);
    for (let i = 0; i < input.length; i++) {
      const content = input[i]!;
      if (content.role !== "user") {
        contents.push(content);
        continue;
      }
      const blocks = content.parts as Block[];
      const detached: Block[] = [];
      const withResults = blocks.map((block) => {
        const result = block.functionResponse as GeminiToolResult | undefined;
        const taken =
          result &&
          strip(
            [parts.writeText(toolResultText(result))],
            result.id === undefined ? unclaimed : from(result.id),
          );
        if (!taken) return block;
        for (const file of taken.files) delivered.add(file);
        const files = taken.files.map(parts.writePdf);
        const functionResponse = withToolResultText(result, resultText(taken, ""));
        // Every model pi-ai sends the call ids to takes files inside a result. One it sends none
        // to does when pi-ai put an image there; else its files go in a user turn.
        if (files.length && (result.id !== undefined || result.parts)) {
          functionResponse.parts = [...(result.parts ?? []), ...files];
        } else detached.push(...files);
        return { ...block, functionResponse };
      });
      const taken = strip(withResults, from());
      const next = taken ? [...taken.blocks, ...taken.files.map(parts.writePdf)] : withResults;
      contents.push(sameBlocks(next, blocks) ? content : { ...content, parts: next });
      if (!detached.length) continue;
      const images = input[i + 1];
      const imageParts = images?.role === "user" ? (images.parts as Block[]) : [];
      if (imageParts[0]?.text === GEMINI_TOOL_IMAGE_CAPTION) {
        input[i + 1] = { ...images, parts: [...imageParts, ...detached] };
      } else {
        contents.push({ role: "user", parts: [parts.writeText("Tool result PDF:"), ...detached] });
      }
    }
    return contents;
  },
};

const ENCODERS = {
  "openai-responses": RESPONSES,
  "openai-codex-responses": RESPONSES,
  "anthropic-messages": ANTHROPIC,
  "openai-completions": COMPLETIONS,
  "google-generative-ai": GEMINI,
} satisfies Record<PdfWireApi, PdfEncoder>;

/**
 * Pi's session message types carry only text and images. Keep PDFs out of those
 * messages and attach them at serialization, to the same user or tool result
 * that supplied them. A new turn starts with an empty set.
 */
export function createTurnPdfInput(
  model: { api: string; compat?: unknown },
  delivery: FileDelivery,
): TurnPdfInput {
  // `pdf` holds only for an API with a PDF wire format.
  const api = delivery.pdf ? (model.api as PdfWireApi) : undefined;
  const encoder: PdfEncoder | undefined = api && ENCODERS[api];
  const parts: PdfWireParts | undefined = api && WIRE_PARTS[api];
  const unsupported = api
    ? undefined
    : delivery.image
      ? PDF_NOT_SENT.format
      : PDF_NOT_SENT.textOnly;
  const files: StoredFile[] = [];
  let remainingBytes = TURN_PDF_MAX_BYTES;
  let warned = false;

  const strip: Strip = (blocks, owns) => {
    const owned = new Set<StoredFile>();
    let changed = false;
    const kept = blocks.flatMap((block) => {
      let text = block && parts?.textOf(block);
      if (!text?.includes(REFERENCE_PREFIX)) return [block];
      changed = true;
      for (const file of files) {
        if (!owns(file) || !text.includes(file.receipt.reference)) continue;
        owned.add(file);
        text = text.replaceAll(file.receipt.reference, "");
      }
      // A reference this item does not own (another call's, or one copied into a summary) is
      // dropped, never sent as text.
      text = text.replace(REFERENCE, "").trim();
      return text ? [{ ...block, text }] : [];
    });
    return changed ? { blocks: kept, files: [...owned] } : undefined;
  };

  return {
    ...(unsupported ? { unsupported } : {}),
    add({ name, data }, toolCallId) {
      if (!encoder) return { note: unsupported! };
      const size = Buffer.byteLength(data, "base64");
      if (!size) return { note: "No PDF content was available." };
      const filename = sanitizeFilename(name);
      const source = toolCallId === undefined ? undefined : encoder.source(toolCallId);
      const duplicate = files.find(
        (f) => f.source === source && f.name === filename && f.data === data,
      );
      if (duplicate) return duplicate.receipt;
      if (size > remainingBytes) {
        return {
          note: `PDF omitted: the turn's inline file size limit was reached. ${INLINE_RUN_HINT}`,
        };
      }
      remainingBytes -= size;
      const receipt = { reference: `${REFERENCE_PREFIX}${crypto.randomUUID()}]` };
      files.push({ source, receipt, name: filename, data });
      return receipt;
    },
    extension(pi) {
      pi.on("before_provider_request", ({ payload }) => {
        if (!encoder || !parts || !files.length || !payload || typeof payload !== "object") return;
        const key = encoder.conversation;
        const items = (payload as Message)[key];
        if (!Array.isArray(items)) return;
        try {
          return { ...payload, [key]: encoder.encode(items, strip, parts, model.compat) };
        } catch (error) {
          // Pi would send the payload unchanged on a throw: never a reference as text.
          if (!warned) {
            warned = true;
            logger.warn("chat PDF encoding failed; the request is sent without its PDFs", {
              api: model.api,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          // The conversation alone is plain JSON: a Gemini payload also holds the abort signal.
          return { ...payload, [key]: JSON.parse(JSON.stringify(items).replace(REFERENCE, "")) };
        }
      });
    },
  };
}
