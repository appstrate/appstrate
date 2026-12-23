// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a model refused a file, decided by a replay, not by the provider's wording. The rule
 * and its replay order: `docs/architecture/FILES.md`.
 */

import {
  isContextOverflow,
  isRetryableAssistantError,
  type ExtensionFactory,
  type Message,
} from "@appstrate/runner-pi";
import {
  classifyModelError,
  describeModelFailure,
  type ModelErrorCategory,
} from "@appstrate/core/model-error";
import { asRecordOrNull } from "@appstrate/core/safe-json";
import {
  toolResultText,
  wireParts,
  withToolResultText,
  type FileKind,
  type GeminiToolResult,
  type WireParts,
} from "../file-input.ts";

/** Names the kind, so the model does not doubt the files of the other kind it did receive. */
const WITHHELD: Record<FileKind, string> = {
  image: "[image withheld: the provider rejected the request carrying it]",
  pdf: "[PDF withheld: the provider rejected the request carrying it]",
};

/** pi-ai's text for a tool result that holds only images; its Mistral adapter marks a failed one. */
const IMAGES_ANNOUNCED = /^(\[tool error\] )?\(see attached image\)$/;

/** Where a payload keeps its conversation, across the APIs: never its tool schemas. */
const CONVERSATION_KEYS = ["messages", "input", "contents"];
/**
 * Where an item of the conversation keeps its parts, across the APIs: messages, their content and
 * tool results only. A tool call's arguments are the model's.
 */
const PART_KEYS = ["content", "output", "parts", "functionResponse"];

type Item = Record<string, unknown>;

function collectKinds(value: unknown, parts: WireParts, kinds: Set<FileKind>): void {
  if (Array.isArray(value)) return value.forEach((item) => collectKinds(item, parts, kinds));
  if (!value || typeof value !== "object") return;
  const item = value as Item;
  const kind = parts.fileKindOf(item);
  if (kind) return void kinds.add(kind);
  for (const key of PART_KEYS) collectKinds(item[key], parts, kinds);
}

/** The file kinds a provider payload's conversation carries. */
function fileKindsIn(payload: unknown, parts: WireParts): Set<FileKind> {
  const kinds = new Set<FileKind>();
  if (payload && typeof payload === "object") {
    for (const key of CONVERSATION_KEYS) collectKinds((payload as Item)[key], parts, kinds);
  }
  return kinds;
}

/** `item` with what it holds under `keys` rewritten. */
function rewriteKeys(
  item: object,
  keys: string[],
  rewrite: (value: unknown, key: string) => unknown,
) {
  const next: Item = { ...item };
  for (const key of keys) if (key in next) next[key] = rewrite(next[key], key);
  return next;
}

function withhold(value: unknown, kinds: ReadonlySet<FileKind>, parts: WireParts): unknown {
  if (Array.isArray(value)) return value.map((item) => withhold(item, kinds, parts));
  if (!value || typeof value !== "object") return value;
  const kind = parts.fileKindOf(value as Item);
  if (kind) {
    if (!kinds.has(kind)) return value;
    const { cache_control } = value as { cache_control?: unknown };
    return { ...parts.writeText(WITHHELD[kind]), ...(cache_control ? { cache_control } : {}) };
  }
  const { role, type } = value as Item;
  const toolResult = role === "tool" || type === "tool_result";
  return rewriteKeys(value, PART_KEYS, (held, key) => {
    if (key === "functionResponse") {
      return withholdFromResult(held as GeminiToolResult, kinds, parts);
    }
    return toolResult && key === "content"
      ? withholdFromToolContent(held, kinds, parts)
      : withhold(held, kinds, parts);
  });
}

/**
 * A tool result's text without the announcement of images now withheld. `pointed`: their pointers
 * are in the same result; else they follow in a user turn, and the text cannot be left empty.
 */
function withoutAnnouncement(text: string, kinds: ReadonlySet<FileKind>, pointed: boolean): string {
  if (!kinds.has("image")) return text;
  return text.replace(IMAGES_ANNOUNCED, (_, failed: string = "") =>
    pointed ? failed.trimEnd() : failed + WITHHELD.image,
  );
}

/** The content of a tool result on the APIs whose parts have a `type`: a text, or parts. */
function withholdFromToolContent(
  content: unknown,
  kinds: ReadonlySet<FileKind>,
  parts: WireParts,
): unknown {
  if (typeof content === "string") return withoutAnnouncement(content, kinds, false);
  if (!Array.isArray(content)) return content;
  const pointed = content.some((part) => parts.fileKindOf(part) === "image");
  return content.flatMap((part) => {
    const text = parts.textOf(part);
    if (text === undefined) return [withhold(part, kinds, parts)];
    const kept = withoutAnnouncement(text, kinds, pointed);
    return kept || !text ? [{ ...part, ...parts.writeText(kept) }] : [];
  });
}

/** A Gemini tool result takes no text among its files: the pointers join its text. */
function withholdFromResult(
  { parts: files = [], ...result }: GeminiToolResult,
  kinds: ReadonlySet<FileKind>,
  parts: WireParts,
): GeminiToolResult {
  const pointers: string[] = [];
  const kept = files.filter((file) => {
    const kind = parts.fileKindOf(file);
    if (!kind || !kinds.has(kind)) return true;
    pointers.push(WITHHELD[kind]);
    return false;
  });
  const text = withoutAnnouncement(
    toolResultText(result),
    kinds,
    pointers.includes(WITHHELD.image),
  );
  return {
    ...withToolResultText(result, [...(text ? [text] : []), ...pointers].join("\n")),
    ...(kept.length ? { parts: kept } : {}),
  };
}

/** The payload with every file part of these kinds replaced by a text pointer. */
function withholdFiles(payload: unknown, kinds: ReadonlySet<FileKind>, parts: WireParts): unknown {
  if (!payload || typeof payload !== "object") return payload;
  return rewriteKeys(payload, CONVERSATION_KEYS, (items) => withhold(items, kinds, parts));
}

type AssistantMessage = Extract<Message, { role: "assistant" }>;

/** A request timeout and a conflict are 4xx a retry can clear: not a verdict on the file. */
const TRANSIENT_REQUEST_STATUSES = new Set([408, 409]);

/** Responses error frames can carry a code without an HTTP status. */
const NON_FILE_ERROR_CODES = new Set([
  "authentication_error",
  "invalid_api_key",
  "permission_denied",
  "insufficient_quota",
  "usage_limit_reached",
  "usage_not_included",
  "rate_limit_exceeded",
  "server_error",
  "context_length_exceeded",
]);

/**
 * The category a failed call is a refusal candidate under, or undefined when it is not one.
 * An invalid request, or a failure with no recognised cause: Codex reports a refused file with
 * no status in its text, so the response's status, when observed, outranks the text. Never auth,
 * quota, throttling, a 5xx, Pi's own transient or overflow verdicts — the llm-proxy's 413 body
 * limit among them.
 */
function refusalCategory(
  message: AssistantMessage,
  observed?: number,
): ModelErrorCategory | undefined {
  const text = (message.errorMessage ?? "").trim();
  const status = observed ?? describeModelFailure(text).status;
  if (status !== undefined && (status >= 500 || TRANSIENT_REQUEST_STATUSES.has(status)))
    return undefined;
  const { category } = classifyModelError({
    message: text,
    ...(status !== undefined ? { status } : {}),
  });
  if (category !== "invalid_request" && category !== "unknown") return undefined;
  // A known 4xx is authoritative over its prose; Pi's transient patterns judge the rest.
  if (category === "unknown" && isRetryableAssistantError(message)) return undefined;
  return isContextOverflow(message) ? undefined : category;
}

/** The client was already streamed part of this attempt's answer: a replay would add a second. */
function streamedContent(message: AssistantMessage): boolean {
  return message.content.some(
    (part) =>
      part.type === "toolCall" ||
      (part.type === "text" && part.text !== "") ||
      (part.type === "thinking" && part.thinking !== ""),
  );
}

interface FileRefusal {
  /** Must be the last `before_provider_request` handler: it reads and edits the payload as sent. */
  extension: ExtensionFactory;
  /**
   * The kinds withheld from a replay that then succeeded, for the server log. Not the refused
   * ones: after the escalation, either kind could have been the cause.
   */
  withheldKinds(): FileKind[];
  /** The first failure's text when every replay was refused the same way: the turn's error. */
  originalError(): string | undefined;
}

interface Suspect {
  kinds: FileKind[];
  error: string;
  category: ModelErrorCategory;
}

interface Replay {
  /** Every kind withheld so far by this replay chain. */
  kinds: FileKind[];
  /** Kinds that rode the failed request and are still sent, for the one escalation. */
  remaining: FileKind[];
  /** The failed request's error, before any replay. */
  error: string;
  /** The failed request's refusal category: a replay failing under it is refused the same way. */
  category: ModelErrorCategory;
  /** The latest replay's own failure, retries included. */
  lastCategory?: ModelErrorCategory;
}

export function createFileRefusal(api: string | null | undefined): FileRefusal {
  // An API without known part types carries no file the refusal can see: it never replays.
  const parts = wireParts(api);
  const withheld = new Set<FileKind>();
  const answeredWithout = new Set<FileKind>();
  let sent: FileKind[] = [];
  let responseStatus: number | undefined;
  let nonFileStreamError = false;
  // Pi can retry a failed attempt before settling the step. Its earlier output is still visible.
  let stepStreamed = false;
  let suspect: Suspect | undefined;
  let replay: Replay | undefined;
  let original: string | undefined;

  return {
    withheldKinds: () => [...answeredWithout],
    originalError: () => original,
    extension(pi) {
      pi.on("before_provider_request", ({ payload }) => {
        if (!parts) return;
        const sending = withheld.size ? withholdFiles(payload, withheld, parts) : payload;
        sent = [...fileKindsIn(sending, parts)];
        responseStatus = undefined;
        nonFileStreamError = false;
        return withheld.size ? sending : undefined;
      });
      // Only some adapters report a refused response here (Codex does); a 2xx says nothing of a
      // failure later in its stream.
      pi.on("after_provider_response", ({ status }) => {
        responseStatus = status >= 400 ? status : undefined;
      });
      if (api === "openai-codex-responses" || api === "openai-responses") {
        pi.on("provider_stream_event", ({ data }) => {
          const frame = asRecordOrNull(data);
          if (frame?.type !== "error" && frame?.type !== "response.failed") return;
          // A failure inside an HTTP 200 SSE stream carries its own verdict.
          const error = asRecordOrNull(
            frame.type === "error" ? frame.error : asRecordOrNull(frame.response)?.error,
          );
          if (typeof frame.status === "number" && frame.status >= 400 && frame.status < 600) {
            responseStatus = frame.status;
          }
          nonFileStreamError = [frame.code, error?.code, error?.type].some(
            (code) => typeof code === "string" && NON_FILE_ERROR_CODES.has(code),
          );
        });
      }
      // Errors are judged where Pi settles a run, after its own retries.
      pi.on("turn_end", ({ message }) => {
        if (message.role !== "assistant") return;
        const m = message as AssistantMessage;
        if (m.stopReason !== "error") {
          if (m.stopReason !== "aborted") {
            for (const kind of replay?.kinds ?? []) answeredWithout.add(kind);
          }
          stepStreamed = false;
          suspect = replay = original = undefined;
          return;
        }
        stepStreamed ||= streamedContent(m);
        const category =
          stepStreamed || nonFileStreamError ? undefined : refusalCategory(m, responseStatus);
        if (replay) {
          replay.lastCategory = category;
        } else {
          suspect =
            sent.length && category
              ? { kinds: sent, error: m.errorMessage ?? "", category }
              : undefined;
        }
      });
      pi.on("agent_before_settle", ({ outcome, context }) => {
        if (outcome !== "error" || (!suspect && !replay)) return;
        const failed = context.contextEntries.findLast(
          ({ sourceEntry }) =>
            sourceEntry.type === "message" && sourceEntry.message.role === "assistant",
        )?.sourceEntry;
        if (failed?.type !== "message" || failed.message.role !== "assistant") return;
        if (failed.message.stopReason !== "error") return;
        const refusedAgain = replay !== undefined && replay.lastCategory === replay.category;
        if (replay && !(refusedAgain && replay.remaining.length)) {
          original = refusedAgain ? replay.error : undefined;
          replay = undefined;
          return;
        }
        if (replay) {
          replay = { ...replay, kinds: [...replay.kinds, ...replay.remaining], remaining: [] };
        } else {
          // A new PDF beside an image already read must not cut the image: PDFs go first.
          const both = suspect!.kinds.includes("pdf") && suspect!.kinds.length > 1;
          const kinds: FileKind[] = both ? ["pdf"] : suspect!.kinds;
          replay = {
            kinds,
            remaining: suspect!.kinds.filter((kind) => !kinds.includes(kind)),
            error: suspect!.error,
            category: suspect!.category,
          };
          suspect = undefined;
        }
        for (const kind of replay.kinds) withheld.add(kind);
        // Omitted like Pi's own retries omit a failed attempt; it ran no tool.
        return {
          entries: [{ type: "context_edit", targetId: failed.id, replacement: null }],
          continue: true,
        };
      });
    },
  };
}
