// SPDX-License-Identifier: Apache-2.0

/**
 * Google Gemini adapter (`POST …/models/{model}:streamGenerateContent`).
 *
 * `prepareRequest` refuses whatever Google bills outside the tokens read here, or at another
 * price than the text one, the only input price of Pi's cost records. Audio and video cost
 * more; a `fileData` names media nothing here sees; a context cache is billed by the hour.
 *
 * Every chunk carries the cumulative `usageMetadata`. Mapping, in parity with the runner's
 * pi-ai (`google-generative-ai.js`):
 *
 *   cacheRead = cachedContentTokenCount
 *   input     = promptTokenCount − cacheRead
 *   output    = candidatesTokenCount + thoughtsTokenCount
 */

import type { LlmProxyAdapter } from "./types.ts";
import { invalidRequest } from "../../lib/errors.ts";
import {
  asRecord,
  parseSseDataFrame,
  refuseUnmeteredFields,
  tokenCount,
  upstreamHeaders,
} from "./helpers.ts";

/** Google reads a body field under its camelCase or its snake_case name. */
const spellings = (field: string): string[] => [
  field,
  field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
];

/** What `record` sets for `field`, under either name; `null` is unset, as in proto JSON. */
function fieldValues(record: Record<string, unknown>, field: string): unknown[] {
  return spellings(field)
    .map((name) => record[name])
    .filter((value) => value != null);
}

/** Google reads a lone value as a one-item list. */
const itemsOf = (record: Record<string, unknown>, field: string): unknown[] =>
  fieldValues(record, field).flat();

const STANDARD_SERVICE_TIERS: readonly unknown[] = ["standard", "unspecified"];

function hasOnlyKeys(value: unknown, allowed: readonly string[]): boolean {
  const record = asRecord(value);
  return record !== null && Object.keys(record).every((key) => allowed.includes(key));
}

/** Media billed at the text price; the `application/` types left out may hold sound. */
const TEXT_PRICED_MEDIA = /^(?:image|text|application(?!\/(?:ogg|mp4|octet-stream)\b))\//i;

/** `value` as an object: what is not one would pass the checks unread. */
function objectOf(value: unknown, param: string): Record<string, unknown> {
  const record = asRecord(value);
  if (!record) throw invalidRequest(`\`${param}\` must be an object`, param);
  return record;
}

function refuseUnpricedMedia(content: Record<string, unknown>): void {
  for (const value of itemsOf(content, "parts")) {
    const part = objectOf(value, "parts");
    refuseUnmeteredFields(part, spellings("fileData"));
    for (const blob of fieldValues(part, "inlineData")) {
      const types = fieldValues(objectOf(blob, "inlineData"), "mimeType");
      if (
        types.length === 0 ||
        !types.every((type) => typeof type === "string" && TEXT_PRICED_MEDIA.test(type))
      ) {
        throw invalidRequest(
          "`inlineData.mimeType` must name an image, a text or a document: the cost of any other media cannot be metered",
          "inlineData.mimeType",
        );
      }
    }
    for (const result of fieldValues(part, "functionResponse")) {
      refuseUnpricedMedia(objectOf(result, "functionResponse"));
    }
  }
}

export const googleGenerativeAiAdapter: LlmProxyAdapter = {
  apiShape: "google-generative-ai",

  buildUpstreamHeaders(incoming, apiKey) {
    const headers = upstreamHeaders(incoming, { "x-goog-api-key": apiKey });
    // Names the project Google bills: never the caller's choice.
    headers.delete("x-goog-user-project");
    return headers;
  },

  prepareRequest(body) {
    refuseUnmeteredFields(body, spellings("cachedContent"));
    if (
      !itemsOf(body, "tools").every((tool) => hasOnlyKeys(tool, spellings("functionDeclarations")))
    ) {
      throw invalidRequest("Only `functionDeclarations` tools are supported", "tools");
    }
    if (fieldValues(body, "serviceTier").some((tier) => !STANDARD_SERVICE_TIERS.includes(tier))) {
      throw invalidRequest("`serviceTier` must be `standard`", "serviceTier");
    }
    for (const field of ["contents", "systemInstruction"]) {
      for (const content of itemsOf(body, field)) refuseUnpricedMedia(objectOf(content, field));
    }
    for (const value of fieldValues(body, "generationConfig")) {
      const config = objectOf(value, "generationConfig");
      refuseUnmeteredFields(config, [...spellings("speechConfig"), ...spellings("imageConfig")]);
      if (itemsOf(config, "responseModalities").some((modality) => modality !== "TEXT")) {
        throw invalidRequest(
          "`generationConfig.responseModalities` must be `TEXT`",
          "generationConfig.responseModalities",
        );
      }
      if (!itemsOf(config, "responseFormat").every((format) => hasOnlyKeys(format, ["text"]))) {
        throw invalidRequest(
          "`generationConfig.responseFormat` must be `text`",
          "generationConfig.responseFormat",
        );
      }
    }
  },

  parseJsonUsage(body) {
    const usage = asRecord(asRecord(body)?.["usageMetadata"]);
    const prompt = tokenCount(usage?.["promptTokenCount"]);
    const candidates = tokenCount(usage?.["candidatesTokenCount"]);
    const thoughts = tokenCount(usage?.["thoughtsTokenCount"]);
    if (prompt === undefined && candidates === undefined && thoughts === undefined) return null;
    const cacheRead = tokenCount(usage?.["cachedContentTokenCount"]);
    return {
      inputTokens: Math.max(0, (prompt ?? 0) - (cacheRead ?? 0)),
      outputTokens: (candidates ?? 0) + (thoughts ?? 0),
      ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    };
  },

  parseSseUsage(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const usage = googleGenerativeAiAdapter.parseJsonUsage(parseSseDataFrame(events[i]!));
      if (usage) return usage;
    }
    return null;
  },
};
