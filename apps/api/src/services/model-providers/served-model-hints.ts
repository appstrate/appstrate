// SPDX-License-Identifier: Apache-2.0

/**
 * What one entry of a provider's `GET /models` says about its model: vLLM
 * `max_model_len`, Mistral `capabilities`, OpenRouter `context_length` /
 * `architecture` / `supported_parameters`, LM Studio `max_context_length`,
 * Google `inputTokenLimit` / `outputTokenLimit` / `thinking`.
 */

import { MODEL_INPUT_MODALITIES, type ModelInputModality } from "@appstrate/core/module";
import { asRecordOrNull } from "@appstrate/core/safe-json";

/** Context-window fields, in the order the first positive integer wins. */
const CONTEXT_WINDOW_FIELDS = [
  "max_model_len",
  "context_length",
  "max_context_length",
  "inputTokenLimit",
] as const;

/** What a listing entry says about the model, beyond its id. Only the keys it published. */
export interface ServedModelHints {
  contextWindow?: number;
  maxTokens?: number;
  input?: ModelInputModality[];
  reasoning?: boolean;
}

function readPositiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function readBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function readStringArray(value: unknown): string[] | null {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : null;
}

/** Per entry, whatever the container shape. A wrong-typed value leaves its key absent. */
export function readServedModelHints(entry: Record<string, unknown>): ServedModelHints {
  const hints: ServedModelHints = {};

  for (const field of CONTEXT_WINDOW_FIELDS) {
    const contextWindow = readPositiveInt(entry[field]);
    if (contextWindow !== null) {
      hints.contextWindow = contextWindow;
      break;
    }
  }

  const maxTokens =
    readPositiveInt(asRecordOrNull(entry.top_provider)?.max_completion_tokens) ??
    readPositiveInt(entry.max_output_tokens) ??
    readPositiveInt(entry.outputTokenLimit);
  if (maxTokens !== null) hints.maxTokens = maxTokens;

  const capabilities = asRecordOrNull(entry.capabilities);
  const modalities = readStringArray(asRecordOrNull(entry.architecture)?.input_modalities);
  if (modalities !== null) {
    const input = MODEL_INPUT_MODALITIES.filter((m) => modalities.includes(m));
    if (input.length > 0) hints.input = input;
  } else {
    const vision = readBoolean(capabilities?.vision);
    if (vision !== null) hints.input = vision ? ["text", "image"] : ["text"];
  }

  if (readStringArray(entry.supported_parameters)?.includes("reasoning")) {
    hints.reasoning = true;
  } else {
    const reasoning = readBoolean(capabilities?.reasoning) ?? readBoolean(entry.thinking);
    if (reasoning !== null) hints.reasoning = reasoning;
  }

  return hints;
}
