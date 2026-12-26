// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Appstrate

/**
 * What a loop hands the model of a result of the platform's own MCP tools, for the host that serves
 * them as a tool source (`ToolSource.finishResult`, `ToolSourceHostOptions.finishResult`). The
 * order is part of the contract: the connect links become typed offers first, then the loop's
 * budget step keeps what does not fit, so neither the model, nor the store, nor a later chunked
 * read ever sees a link the redaction took out; then the images and the files the model can read;
 * then the loop's budget note.
 */

import { fileTypeFromBuffer } from "file-type";
import { RESULT_NOTE_META_KEY } from "@appstrate/core/chat-contract";
import {
  offerScopeOf,
  REDACTED_CONNECT_LINK,
  redactMcpResult,
  RUN_REDACTED_CONNECT_LINK,
  type ConnectOffer,
  type OfferScope,
  type RedactedMcpResult,
} from "@appstrate/core/connect-offer";
import { formatTurnBudgetNote, turnBudgetNoteBlock } from "@appstrate/core/chat-turn-metadata";
import { FILE_NAME_META_KEY } from "@appstrate/core/file-uri";
import {
  memoryChangeSchema,
  readToolPresentation,
  type MemoryChange,
  type ToolPresentation,
} from "@appstrate/core/mcp-presentation";
import { unwrapMcpResult } from "@appstrate/core/mcp-result";
import { isRasterImageMime, normalizeMime } from "@appstrate/core/mime";
import {
  isRelayedResult,
  RESOURCE_BLOB_MAX_BYTES,
  RESOURCE_OVERSIZED_NOTE,
  RESOURCE_TEXT_MAX_BYTES,
  type AppstrateMcpClient,
  type CallToolResult,
} from "@appstrate/mcp-transport";
import { mcpContentToPi } from "./mcp-forward.ts";
import type { TurnPdfInput } from "./pdf-input.ts";
import type { ExtensionAPI, ExtensionFactory } from "./pi-sdk.ts";
import type { KeptToolResult } from "./read-resource-tool.ts";
import type { ToolSourceFinishContext } from "./tool-source.ts";

const PDF_MIME = "application/pdf";

type TextBlock = { type: "text"; text: string; annotations?: unknown; _meta?: unknown };

/** A platform tool's result as Pi takes it, with what a host stores or shows beside the content. */
export interface PlatformToolResult {
  content: Array<TextBlock | { type: "image"; data: string; mimeType: string }>;
  isError?: true;
  /**
   * `content` with a pointer in place of each block whose bytes the transcript never holds (an
   * image, a PDF): what is stored, and what the next turns send. Absent when it holds none.
   */
  persistedContent?: TextBlock[];
  details: unknown;
  /**
   * Typed connect offers for the UI cards — one per connect URL the payload
   * carried, in walk order; omitted entirely when there were none, so a payload
   * without connect links stays byte-identical. pi-ai never serializes the
   * field upstream.
   * CONTRACT: pi-agent-core preserves unknown result fields across the
   * `afterToolCall` hook — `finalizeExecutedToolCall` SPREADS the original
   * result (`{...result, content, details, usage, terminate}`, `agent-loop.js`),
   * so a configured hook cannot strip this field. Re-check on an SDK bump:
   * `details` is redacted and nothing would fall back.
   */
  connectOffers?: ConnectOffer[];
  /**
   * The platform marked the result relayed (`_meta["dev.appstrate/relayed"]`): a third party
   * wrote it whole, so it was passed on verbatim. Persisted beside `connectOffers` (same
   * contract), so a replay walks the stored text under the scope the live call had.
   */
  relayed?: true;
  /** The platform's `readToolPresentation`: the UI stream's metadata, never the model's. */
  presentation?: ToolPresentation;
  /** The note the call changed, stored for the reader's screen; set for the platform's own tools alone. */
  memory?: MemoryChange;
}

/**
 * The note a result of the platform's own run tools changed, as a field of the Pi result it became.
 * Never read off another server's result, which could claim one.
 */
export function memoryChangeOf(result: CallToolResult): Pick<PlatformToolResult, "memory"> {
  const parsed = memoryChangeSchema.safeParse(
    (result.structuredContent as { memory?: unknown } | undefined)?.memory,
  );
  return parsed.success && result.isError !== true ? { memory: parsed.data } : {};
}

/** How far a loop is, as its budget note states it. */
export interface LoopBudget {
  /** Absolute instant the loop ends. */
  deadlineAt: number;
  /** Model calls started so far (`TranscriptDriver.modelCalls`). */
  stepCount: () => number;
  /** Clock seam (tests inject a fixed now). */
  now?: () => number;
}

/** How {@link finishPlatformResult} serves one loop. */
export interface PlatformResultOptions {
  /**
   * The loop's large-result step: text over its budget is kept, and a notice stands for it.
   * `source` names what produced it, in the store's logs.
   */
  link(
    result: CallToolResult,
    source: string,
    toolCallId: string,
  ): KeptToolResult | Promise<KeptToolResult>;
  /**
   * The files a read embeds that {@link link} takes too: `text`, its texts, budgeted like any
   * other; `all`, every one, for a step that keeps files where the loop's tools read them. Absent:
   * a text file reaches the model whole.
   */
  linksFiles?: "text" | "all";
  /** Whether the model reads images. */
  images: boolean;
  /** What hands the model a PDF, when it reads them. */
  pdfInput?: TurnPdfInput;
  /** Ends each result with the budget note. */
  budget?: LoopBudget;
  /**
   * What only a surface with a screen shows: the connect offers as cards, and the outcome of a text
   * kept behind a link, summarized from the text first as fields of the result. Without it, a
   * result carries neither, and a hidden link sends the model to its own answer.
   */
  screen?: { linkedSummary: (payload: unknown) => object | undefined };
}

/**
 * Finish a platform tool's result, projected for the model (`assistantVisibleMcpResult`). A failed
 * result is RETURNED (`isError`), never thrown, so its offers and details survive.
 */
export async function finishPlatformResult(
  result: CallToolResult,
  call: ToolSourceFinishContext,
  options: PlatformResultOptions,
): Promise<PlatformToolResult> {
  const finished = await deliver(result, call, options);
  return options.budget ? withTurnBudgetNote(finished, options.budget) : finished;
}

async function deliver(
  received: CallToolResult,
  call: ToolSourceFinishContext,
  options: PlatformResultOptions,
): Promise<PlatformToolResult> {
  if (call.toolName === "call_integration_tool" && isRelayedResult(received)) {
    const { redacted, delivered, shown } = await linkedDelivery(received, call, options);
    return { ...(await relayedToolResult(redacted, delivered, options.images)), ...shown };
  }
  const resources = readsGovernedFile(call)
    ? received.content.flatMap((block) => (block.type === "resource" ? [block.resource] : []))
    : [];
  const linked = (resource: EmbeddedResource) =>
    options.linksFiles === "all" || (options.linksFiles === "text" && "text" in resource);
  const rest =
    resources.length === 0
      ? received
      : {
          ...received,
          content: received.content.filter(
            (block) => block.type !== "resource" || linked(block.resource),
          ),
        };
  const { redacted, delivered, shown } = await linkedDelivery(rest, call, options);
  const result = {
    ...projectedToPi(redacted, delivered, piContentOf(delivered.content)),
    ...shown,
  };
  const files = resources.filter((resource) => !linked(resource) || isShownFile(resource));
  if (files.length === 0) return result;
  const file = readableResources(files, options, call.toolCallId);
  return {
    ...result,
    content: [...result.content, ...file.content],
    ...(file.persistedContent && {
      persistedContent: [
        ...result.content.filter((block) => block.type === "text"),
        ...file.persistedContent,
      ],
    }),
  };
}

type EmbeddedResource = Awaited<ReturnType<AppstrateMcpClient["readResource"]>>["contents"][number];

/** A file a model may be shown as it is, beside the copy its loop's step keeps of it. */
function isShownFile(resource: EmbeddedResource): boolean {
  const mimeType = normalizeMime(resource.mimeType);
  return "blob" in resource && (mimeType === PDF_MIME || isRasterImageMime(mimeType));
}

/** Whether the call reads a platform file: only then is an embedded resource a governed one. */
function readsGovernedFile({ toolName, args }: ToolSourceFinishContext): boolean {
  if (toolName === "read") return true;
  const sent = args.arguments;
  return (
    toolName === "call_integration_tool" &&
    typeof sent === "object" &&
    sent !== null &&
    "read_as_file" in sent &&
    sent.read_as_file === true
  );
}

/**
 * Wrap an arbitrary payload as a Pi tool result. The channel split is the
 * point. The model-visible channel: `content` is what pi-ai serializes to
 * the MODEL, so connect links are redacted there; the connect URLs surface
 * ONLY through the typed `connectOffers` field the connect cards read.
 * `details` (Pi's in-memory UI channel, never stored) carries the redacted
 * payload — the live URLs live in exactly one place.
 */
export function toPiToolResult(payload: unknown, scope: OfferScope): PlatformToolResult {
  const { redacted, offers } = scope(payload);
  return {
    content: [{ type: "text", text: JSON.stringify(redacted) }],
    details: redacted,
    ...(offers.length > 0 ? { connectOffers: offers } : {}),
  };
}

/**
 * Adapt an MCP `CallToolResult` to Pi's `AgentToolResult` (every block as text). `scope` says
 * which part of the payload may carry a connect offer ({@link offerScopeOf}); a result the
 * platform marked relayed keeps the mark ({@link PlatformToolResult.relayed}).
 */
export function mcpResultToPi(
  result: {
    content: Array<Record<string, unknown>>;
    structuredContent?: unknown;
    isError?: boolean;
    _meta?: unknown;
  },
  scope: OfferScope,
): PlatformToolResult {
  const redacted = redactMcpResult(result as RemoteToolResult, scope);
  return {
    ...projectedToPi(redacted, redacted.result, piContentOf(redacted.result.content)),
    ...offersOf(redacted),
  };
}

type RemoteToolResult = Awaited<ReturnType<AppstrateMcpClient["callTool"]>>;

type RedactedResult = RedactedMcpResult<RemoteToolResult>;

/**
 * Pi tool results the LLM reads are text/image; every other block becomes text so the
 * model still sees it, and an image as a pointer.
 */
function piContentOf(content: RemoteToolResult["content"]): PlatformToolResult["content"] {
  return mcpContentToPi(content, { images: "pointer", resources: "payload" });
}

/**
 * The Pi result of a redacted tool result whose `delivered` form (`redacted.result`, or what the
 * budget step made of it) the model reads as `content`.
 */
function projectedToPi(
  redacted: RedactedResult,
  delivered: RemoteToolResult,
  content: PlatformToolResult["content"],
): PlatformToolResult {
  const { result, structured } = redacted;
  const presentation = readToolPresentation(result._meta);
  return {
    content,
    // `details` is Pi's in-memory UI channel (never serialized to the model,
    // stripped before persistence) — redacted all the same, so the live URLs
    // exist only in the typed `connectOffers` field the connect cards read.
    details: structured ? structured.redacted : { ...delivered, content },
    // Pi keeps a returned `isError` with the rest of the result (`executePreparedToolCall`).
    ...(result.isError === true ? { isError: true as const } : {}),
    ...(isRelayedResult(result) ? { relayed: true as const } : {}),
    ...(presentation && { presentation }),
  };
}

/** The redacted links as a result's `connectOffers`; nothing when there were none. */
function offersOf({ offers }: RedactedResult): Pick<PlatformToolResult, "connectOffers"> {
  return offers.length > 0 ? { connectOffers: offers } : {};
}

async function liveRelayedImage(
  block: Extract<RemoteToolResult["content"][number], { type: "image" }>,
  sendsImages: boolean,
): Promise<PlatformToolResult["content"][number]> {
  const mimeType = normalizeMime(block.mimeType);
  if (!isRasterImageMime(mimeType)) return { type: "text", text: "Unsupported image format." };
  if (!sendsImages) return { type: "text", text: "The current model cannot read images." };
  if (Buffer.byteLength(block.data, "base64") > RESOURCE_BLOB_MAX_BYTES) {
    return { type: "text", text: RESOURCE_OVERSIZED_NOTE };
  }
  // MCP validates base64. The integration supplies the MIME type, so verify it against the bytes.
  const detected = await fileTypeFromBuffer(Buffer.from(block.data, "base64")).catch(
    () => undefined,
  );
  if (detected?.mime !== mimeType) {
    return {
      type: "text",
      text: "Invalid image data or image format does not match its declared MIME type.",
    };
  }
  return { type: "image", mimeType, data: block.data };
}

/**
 * A relayed result as delivered (`delivered`: after the budget step): only the inline image data
 * reaches the model. A remote URI never triggers a read.
 */
async function relayedToolResult(
  redacted: RedactedResult,
  delivered: RemoteToolResult,
  sendsImages: boolean,
): Promise<PlatformToolResult> {
  const blocks = delivered.content;
  const projected = projectedToPi(redacted, delivered, piContentOf(blocks));
  if (!blocks.some((block) => block.type === "image")) return projected;
  const content = [...projected.content];
  for (const [index, block] of blocks.entries()) {
    if (block.type === "image") content[index] = await liveRelayedImage(block, sendsImages);
  }
  const persistedContent = content.map((block) =>
    block.type === "text" ? block : unstoredBlock("image", block.mimeType, block.data),
  );
  return { ...projected, content, persistedContent };
}

/** What stands on the transcript for a block of base64 `data` the model was given for this turn. */
function unstoredBlock(kind: "image" | "file", mimeType: string, data: string): TextBlock {
  const bytes = Buffer.byteLength(data, "base64");
  return { type: "text", text: `[${kind} ${mimeType}, ${bytes} bytes, read for this turn]` };
}

/** The longest {@link RESULT_NOTE_META_KEY} sentence the model is shown, in UTF-16 units. */
const RESULT_NOTE_MAX_CHARS = 500;

/**
 * The platform's sentence on what a result's text left out, bounded; `undefined` without one.
 * Honoured only on a result the platform authored, never on a relayed one (`isRelayedResult`):
 * the sentence is shown to the model beside the link notice, outside the text a remote server
 * wrote, so a remote server's `_meta` must never be able to speak there as the platform.
 */
function resultNoteOf(received: CallToolResult): string | undefined {
  if (isRelayedResult(received)) return undefined;
  const note = received._meta?.[RESULT_NOTE_META_KEY];
  if (typeof note !== "string" || note.trim() === "") return undefined;
  if (note.length <= RESULT_NOTE_MAX_CHARS) return note;
  const cut = note.slice(0, RESULT_NOTE_MAX_CHARS);
  // Never end on the high half of a surrogate pair.
  return `${/[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut}…`;
}

/**
 * A result redacted, then through the loop's budget step. When the step kept text behind a link, the
 * model reads a notice in its place: the platform's sentence on what that text left out
 * ({@link RESULT_NOTE_META_KEY}, already in the text when it stays inline) follows the notice, or
 * ends the result when the notice names no link. A `call_integration_tool` result is kept under the
 * integration tool's name, for the store's logs. `shown`: what the loop's screen shows beside the result.
 */
async function linkedDelivery(
  received: CallToolResult,
  { toolName, args, toolCallId }: ToolSourceFinishContext,
  { link, screen }: PlatformResultOptions,
): Promise<{
  redacted: RedactedResult;
  delivered: RemoteToolResult;
  shown: Pick<PlatformToolResult, "connectOffers">;
}> {
  const scope = offerScopeOf(toolName, { arguments: args, relayed: isRelayedResult(received) });
  const placeholder = screen ? REDACTED_CONNECT_LINK : RUN_REDACTED_CONNECT_LINK;
  const redacted = redactMcpResult(received, scope, placeholder);
  const offers = screen ? offersOf(redacted) : {};
  const source =
    toolName === "call_integration_tool" && typeof args.tool === "string" ? args.tool : toolName;
  const { result, links } = await link(redacted.result, source, toolCallId);
  if (links.length === 0) return { redacted, delivered: result, shown: offers };
  const note = resultNoteOf(received);
  const at = result.content.findIndex(
    (block) => block.type === "text" && links.some((uri) => block.text.includes(uri)),
  );
  const content =
    note === undefined
      ? result.content
      : result.content.toSpliced(at < 0 ? result.content.length : at + 1, 0, {
          type: "text",
          text: note,
        });
  const summary = screen?.linkedSummary(unwrapMcpResult(redacted.result));
  return { redacted, delivered: { ...result, content }, shown: { ...offers, ...summary } };
}

/**
 * What the model reads of resources the platform served: the one projection of a `resources/read`
 * and of the resources a governed tool call embeds.
 */
export function readableResources(
  resources: readonly EmbeddedResource[],
  opts: Pick<PlatformResultOptions, "images" | "pdfInput">,
  toolCallId: string,
): Pick<PlatformToolResult, "content" | "persistedContent"> {
  const content: PlatformToolResult["content"] = [];
  const stored: TextBlock[] = [];
  const both = (block: TextBlock) => {
    content.push(block);
    stored.push(block);
  };
  let unstored = false;
  for (const resource of resources) {
    const mimeType = normalizeMime(resource.mimeType) || "application/octet-stream";
    const text = "text" in resource ? resource.text : undefined;
    const blob = "blob" in resource ? resource.blob : "";
    const size = text !== undefined ? Buffer.byteLength(text) : Buffer.byteLength(blob, "base64");
    let note = "File read for this turn.";
    if (size > (text !== undefined ? RESOURCE_TEXT_MAX_BYTES : RESOURCE_BLOB_MAX_BYTES)) {
      note = RESOURCE_OVERSIZED_NOTE;
    } else if (text !== undefined) {
      both({ type: "text", text });
    } else if (mimeType === PDF_MIME && opts.pdfInput) {
      const name = resource._meta?.[FILE_NAME_META_KEY];
      const pdf = opts.pdfInput.add(
        { name: typeof name === "string" && name ? name : "document.pdf", data: blob },
        toolCallId,
      );
      if ("reference" in pdf) {
        content.push({ type: "text", text: pdf.reference });
        stored.push(unstoredBlock("file", mimeType, blob));
        unstored = true;
      } else note = pdf.note;
    } else if (isRasterImageMime(mimeType) && opts.images) {
      content.push({ type: "image", mimeType, data: blob });
      stored.push(unstoredBlock("image", mimeType, blob));
      unstored = true;
    } else {
      note = "This file format cannot be read by the current model.";
    }
    if (text === undefined || note === RESOURCE_OVERSIZED_NOTE) {
      both({ type: "text", text: JSON.stringify({ uri: resource.uri, mimeType, size, note }) });
    }
  }
  return { content, ...(unstored && { persistedContent: stored }) };
}

/**
 * Append the budget line to a tool result's MODEL channel.
 *
 * Why the tool result and not the system prompt: the Pi system prompt is built
 * ONCE per session, and pi-ai anchors its Anthropic conversation cache breakpoint
 * on the LAST message of each request — so a per-step note appended as a trailing
 * synthetic message would move the breakpoint every step and never hit the cache
 * again. Written into a tool result the note is frozen into the transcript the
 * moment it is produced, so every later request keeps the exact same prefix and
 * the cache still hits.
 *
 * The note lands in `content`, which the UI parses too (nothing reads `details`),
 * so the payload stops being the only text part. The block is marked
 * (`isTurnBudgetNoteBlock`); readers that want the payload alone drop it by that marker.
 *
 * `nextStep`, what the result asks or tells the model alone, opens the note: it is not the
 * reader's either.
 */
export function withTurnBudgetNote<R extends PlatformToolResult>(
  result: R,
  budget: LoopBudget,
  nextStep?: string,
): R {
  const now = (budget.now ?? Date.now)();
  const text = formatTurnBudgetNote({
    remainingMs: budget.deadlineAt - now,
    stepsUsed: budget.stepCount(),
  });
  const note = turnBudgetNoteBlock(nextStep ? `${nextStep}\n${text}` : text);
  return {
    ...result,
    content: [...result.content, note],
    // What is stored ends with the note too: the next turns send what the model read.
    ...(result.persistedContent && { persistedContent: [...result.persistedContent, note] }),
  };
}

/**
 * `factory` with every result of the tools it registers ending with the turn-budget note
 * ({@link withTurnBudgetNote}).
 */
export function withTurnBudgetNotes(
  factory: ExtensionFactory,
  budget: LoopBudget,
): ExtensionFactory {
  type Registered = Parameters<ExtensionAPI["registerTool"]>[0];
  return (pi) =>
    factory(
      Object.create(pi, {
        registerTool: {
          value: (tool: Registered) =>
            pi.registerTool({
              ...tool,
              async execute(...call: Parameters<Registered["execute"]>) {
                const result = (await tool.execute(...call)) as PlatformToolResult;
                return withTurnBudgetNote(result, budget) as Awaited<
                  ReturnType<Registered["execute"]>
                >;
              },
            }),
        },
      }) as ExtensionAPI,
    );
}
