// SPDX-License-Identifier: Apache-2.0

/**
 * Google Gemini adapter (`POST …/models/{model}:streamGenerateContent`), wire
 * shape `google-generative-ai`.
 *
 * The URL names the model and makes the call a stream; the body carries neither
 * (`LLM_PROXY_ROUTES`). Auth is `x-goog-api-key`: a key in the query would reach
 * access logs.
 *
 * Google reads a body field under its camelCase or its snake_case name, so
 * {@link prepareRequest} looks for both. It refuses what Google bills outside the
 * tokens this adapter reads: server-side tools (search, maps, code execution, …),
 * an explicit context cache (stored by the hour), a non-standard service tier and
 * any output but text.
 *
 * Usage: every chunk carries `usageMetadata`, cumulative, so the last one is the
 * request's. Mapping, in parity with the runner's pi-ai
 * (`google-generative-ai.js`):
 *
 *   cacheRead = cachedContentTokenCount
 *   input     = promptTokenCount − cacheRead
 *   output    = candidatesTokenCount + thoughtsTokenCount
 */

import type { LlmProxyAdapter, UpstreamUsage } from "./types.ts";
import { invalidRequest } from "../../lib/errors.ts";
import {
  asRecord,
  parseSseDataFrame,
  refuseUnmeteredFields,
  tokenCount,
  upstreamHeaders,
} from "./helpers.ts";

const snakeCase = (field: string): string =>
  field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** Both names Google reads `field` under. */
const spellings = (field: string): string[] => [field, snakeCase(field)];

/** What `record` sets for `field`, under either name; `null` is unset, as in proto JSON. */
function fieldValues(record: Record<string, unknown>, field: string): unknown[] {
  return spellings(field)
    .map((name) => record[name])
    .filter((value) => value != null);
}

/** Google reads a lone value as a one-item list. */
const itemsOf = (record: Record<string, unknown>, field: string): unknown[] =>
  fieldValues(record, field).flat();

/** Keys of a tool the caller executes; every other one runs, and bills, at Google. */
const CLIENT_TOOL_KEYS: ReadonlySet<string> = new Set(spellings("functionDeclarations"));

/** The tiers billed at the standard rate, the only one Pi's cost records carry. */
const STANDARD_SERVICE_TIERS: ReadonlySet<unknown> = new Set(["standard", "unspecified"]);

const isClientTool = (tool: unknown): boolean => {
  const record = asRecord(tool);
  return record !== null && Object.keys(record).every((key) => CLIENT_TOOL_KEYS.has(key));
};

export const googleGenerativeAiAdapter: LlmProxyAdapter = {
  apiShape: "google-generative-ai",

  buildUpstreamHeaders(incoming, apiKey) {
    const headers = upstreamHeaders(incoming, { "x-goog-api-key": apiKey });
    // Names the project Google bills: the stored key decides it, never the caller.
    headers.delete("x-goog-user-project");
    return headers;
  },

  prepareRequest(body) {
    refuseUnmeteredFields(body, spellings("cachedContent"));
    if (!itemsOf(body, "tools").every(isClientTool)) {
      throw invalidRequest("Only `functionDeclarations` tools are supported", "tools");
    }
    if (fieldValues(body, "serviceTier").some((tier) => !STANDARD_SERVICE_TIERS.has(tier))) {
      throw invalidRequest("`serviceTier` must be `standard`", "serviceTier");
    }
    for (const value of fieldValues(body, "generationConfig")) {
      const config = asRecord(value);
      if (!config) continue;
      refuseUnmeteredFields(config, [...spellings("speechConfig"), ...spellings("imageConfig")]);
      if (itemsOf(config, "responseModalities").some((modality) => modality !== "TEXT")) {
        throw invalidRequest(
          "`generationConfig.responseModalities` must be `TEXT`",
          "generationConfig.responseModalities",
        );
      }
    }
  },

  parseJsonUsage(body) {
    const usage = asRecord(asRecord(body)?.["usageMetadata"]);
    return usage ? usageFromMetadata(usage) : null;
  },

  parseSseUsage(events) {
    for (let i = events.length - 1; i >= 0; i--) {
      const usage = googleGenerativeAiAdapter.parseJsonUsage(parseSseDataFrame(events[i]!));
      if (usage) return usage;
    }
    return null;
  },
};

function usageFromMetadata(usage: Record<string, unknown>): UpstreamUsage | null {
  const prompt = tokenCount(usage["promptTokenCount"]);
  const candidates = tokenCount(usage["candidatesTokenCount"]);
  const thoughts = tokenCount(usage["thoughtsTokenCount"]);
  if (prompt === undefined && candidates === undefined && thoughts === undefined) return null;
  const cacheRead = tokenCount(usage["cachedContentTokenCount"]);
  return {
    inputTokens: Math.max(0, (prompt ?? 0) - (cacheRead ?? 0)),
    outputTokens: (candidates ?? 0) + (thoughts ?? 0),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
  };
}
