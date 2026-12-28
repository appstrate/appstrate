// SPDX-License-Identifier: Apache-2.0

/** A run and its output items as the response object an OpenAI client reads. */

import type { RunStatus } from "@appstrate/core/run-status";
import { totalTokens, type TokenUsage } from "@appstrate/core/token-usage";
import type { EnrichedRun } from "@appstrate/shared-types";
import type { OutputItem, ResponseObject } from "./schema.ts";

const STATUS: Record<RunStatus, ResponseObject["status"]> = {
  pending: "queued",
  running: "in_progress",
  success: "completed",
  input_required: "completed",
  failed: "failed",
  timeout: "failed",
  cancelled: "cancelled",
};

const seconds = (instant: string) => Math.floor(Date.parse(instant) / 1000);

/** The recorded consumption; the format counts the prompt whole where the platform nets the cache. */
function usageOf(usage: TokenUsage | null): ResponseObject["usage"] {
  if (!usage) return null;
  const { input_tokens: fresh = 0, output_tokens: output = 0 } = usage;
  const { cache_read_input_tokens: cached = 0, cache_creation_input_tokens: written = 0 } = usage;
  return {
    input_tokens: fresh + cached + written,
    input_tokens_details: { cached_tokens: cached, cache_write_tokens: written },
    output_tokens: output,
    // The platform does not count them apart from the output they are part of.
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: totalTokens(usage),
  };
}

/** Why the run failed: the platform's code, then its own words. */
function errorOf(run: EnrichedRun): ResponseObject["error"] {
  if (STATUS[run.status] !== "failed") return null;
  const code = run.model_error?.reason ?? run.model_error?.category ?? run.status;
  return { code: "server_error", message: run.error ? `${code}: ${run.error}` : code };
}

export function toResponse(
  run: EnrichedRun,
  output: OutputItem[],
  background?: boolean,
): ResponseObject {
  return {
    id: run.id,
    object: "response",
    created_at: seconds(run.started_at!),
    // The format dates only a response that completed.
    completed_at: STATUS[run.status] === "completed" ? seconds(run.completed_at!) : null,
    status: STATUS[run.status],
    model: `${run.packageId ?? `${run.agent_scope}/${run.agent_name}`}@${run.version_ref}`,
    output,
    previous_response_id: run.previous_response_id,
    ...(background === undefined ? {} : { background }),
    usage: usageOf(run.token_usage),
    error: errorOf(run),
    access_programs: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
    parallel_tool_calls: true,
    store: true,
    temperature: null,
    text: { format: { type: "text" } },
    tool_choice: "auto",
    tools: (run.client_tools ?? []).map(({ name, description, parameters, strict }) => ({
      type: "function",
      name,
      description: description ?? null,
      parameters,
      strict: strict ?? null,
    })),
    top_p: null,
    truncation: "auto",
  };
}
